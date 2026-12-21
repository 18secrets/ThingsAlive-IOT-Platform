import { Module } from '@nestjs/common';
import { EmbeddingModule } from '../embedding/embedding.module';
import { ClassDocumentController, MachineDocumentController } from './manual.controller';
import { ManualIndexerService } from './manual-indexer.service';
import { ManualService } from './manual.service';
import { PAGE_READER, pageReaderFrom } from './page-reader';

/**
 * Equipment manuals (D68): uploaded PDFs, read into page-numbered passages, searched
 * by meaning and by words, cited by the assistant and beside an alert.
 */
@Module({
  imports: [EmbeddingModule],
  controllers: [ClassDocumentController, MachineDocumentController],
  providers: [
    ManualService,
    ManualIndexerService,
    { provide: PAGE_READER, useFactory: () => pageReaderFrom(process.env) },
  ],
  exports: [ManualService, ManualIndexerService],
})
export class ManualsModule {}
