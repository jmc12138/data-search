export const NEXT_ARCHITECTURE = {
  sourceRoot: 'next/src',
  outputRoot: 'dist-next',
  databasePath: 'data/next/crawl.db',
  legacyRuntimeImportsAllowed: false,
} as const;

export const IMPORT_RULES: {
  legacySourceRoot: string;
  domainForbiddenLayers: readonly string[];
  applicationForbiddenLayers: readonly string[];
} = {
  legacySourceRoot: 'src',
  domainForbiddenLayers: ['application', 'infrastructure', 'interfaces', 'modules', 'runtime'],
  applicationForbiddenLayers: ['infrastructure', 'interfaces', 'modules'],
};
