import { INestApplication } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { AssistantModel, AssistantTurn, ModelReply, ToolDeclaration } from '../src/assistant/assistant-model';
import { AssistantTools } from '../src/assistant/assistant-tools';
import { ANSWER_IN_WORDS, AssistantService, MAX_ROUNDS } from '../src/assistant/assistant.service';
import { RequestScope } from '../src/auth/types/request-scope';
import { createApp } from '../src/main';
import { createTestDataSource, describeDb } from './db';

type Input = { system: string; turns: AssistantTurn[]; tools: ToolDeclaration[] };

/** A model that does what the test says, and remembers what it was shown. */
class ScriptedModel implements AssistantModel {
  readonly name = 'scripted';
  readonly seen: Input[] = [];
  constructor(private readonly step: (input: Input, n: number) => ModelReply) {}
  async generate(input: Input): Promise<ModelReply> {
    this.seen.push({ ...input, turns: [...input.turns] });
    return this.step(input, this.seen.length - 1);
  }
}

const say = (text: string): ModelReply => ({ text, calls: [], tokens: 10 });
const call = (name: string, args: Record<string, unknown> = {}): ModelReply => ({ text: null, calls: [{ name, args }], tokens: 10 });
const ask = (text: string) => [{ role: 'user' as const, text }];
const asksForWords = (input: Input) => {
  const last = input.turns.at(-1)!;
  return last.role === 'user' && 'text' in last && last.text === ANSWER_IN_WORDS;
};

jest.setTimeout(60_000);

/**
 * The last round of an answer, when the model asks for a lookup anyway. Gemini did, on
 * 21 Dec, offered no tools: the answer came back empty and the person read "step limit"
 * although every result was already in the conversation. The model is scripted; the
 * tools, the session and the budget row are real.
 */
describeDb('Ask AI: the last round answers in words', () => {
  let owner: DataSource;
  let app: INestApplication;
  let ds: DataSource;
  let tools: AssistantTools;
  const admin: RequestScope = { tenantId: 'acme', userId: 'u-admin', roles: ['admin'], isPlatformRole: false };
  const service = (model: AssistantModel) => new AssistantService(ds, tools, model, 100_000);

  beforeAll(async () => {
    owner = await createTestDataSource();
    await owner.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`);
    await owner.runMigrations({ transaction: 'all' });
    for (const k of ['ASSISTANT_VERTEX_PROJECT', 'ASSISTANT_VERTEX_LOCATION', 'ASSISTANT_MODEL', 'ASSISTANT_GEMINI_API_KEY']) {
      delete process.env[k];
    }
    process.env.AUTH_JWT_SECRET = 'test-secret-final-round';
    process.env.AUTH_JWT_ISSUER = 'things-alive-final-round-test';
    process.env.CORS_ORIGINS = 'http://localhost:3000';
    app = await createApp({ database: true });
    await app.init();
    ds = app.get(DataSource);
    tools = app.get(AssistantTools);
  }, 60_000);

  afterAll(async () => { await app?.close(); await owner?.destroy(); });
  beforeEach(async () => { await owner.query(`TRUNCATE TABLE "assistant_usage"`); });

  it('a lookup asked for on the last round is answered by asking once more, in words, with what it has', async () => {
    const model = new ScriptedModel((input) =>
      (asksForWords(input) ? say('From the results: nothing is open.') : call('list_equipment')));
    const out = await service(model).chat(admin, ask('What is open on GEN-1?'));
    expect(out).toMatchObject({ reply: 'From the results: nothing is open.', complete: true });
    expect(model.seen).toHaveLength(MAX_ROUNDS + 1);
    const again = model.seen.at(-1)!;
    expect(again.tools).toEqual([]);
    expect(again.system).toMatch(/This is your last step/);
    // Every lookup's result is still in front of it: nothing was dropped to make room.
    expect(again.turns.filter((t) => t.role === 'tool')).toHaveLength(MAX_ROUNDS - 1);
    // Both last-round calls are spent from the day's allowance.
    expect(out.tokens).toBe(10 * (MAX_ROUNDS + 1));
  });

  it('asked once only: a model that still will not answer gets the step-limit reply, not a loop', async () => {
    const model = new ScriptedModel(() => call('list_equipment'));
    const out = await service(model).chat(admin, ask('What is open on GEN-1?'));
    expect(out.complete).toBe(false);
    expect(out.reply).toMatch(/step limit/);
    expect(model.seen).toHaveLength(MAX_ROUNDS + 1);
  });

  it('a last round that answers in words is not asked again', async () => {
    const model = new ScriptedModel((input) => (input.tools.length ? call('list_equipment') : say('Here is what I found.')));
    const out = await service(model).chat(admin, ask('What is open on GEN-1?'));
    expect(out.reply).toBe('Here is what I found.');
    expect(model.seen).toHaveLength(MAX_ROUNDS);
  });
});
