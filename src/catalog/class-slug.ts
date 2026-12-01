/**
 * The shape of a machine type's slug: lowercase letters and digits in words joined by
 * single hyphens, as the New Class form makes one from a name ("diesel-generator").
 *
 * A slug is in every scenario, activation, binding and URL that names the type, and it
 * never changes. An import let "TC 287 New!" through and made a type of it. The import
 * validator and the authoring service say why in words; migration
 * 1766700000000-ClassSlugShape refuses the same thing for any writer. A slug already in the
 * catalog keeps working whatever its shape: refusing a new version of it would strand the
 * machines that name it.
 */
export const CLASS_SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export const classSlugProblem = (slug: string): string | null => (CLASS_SLUG.test(slug)
  ? null
  : `slug "${slug}" must be lowercase letters and digits joined by single hyphens, like "diesel-generator"`);
