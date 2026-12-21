import { readFileSync } from 'node:fs';

// Keep the live stack's billing resources byte for byte. Import only the
// dispatch control dependencies from the reviewed repository template.
function blocks(source, indent) {
  const matches = [...source.matchAll(new RegExp(`^${' '.repeat(indent)}([A-Za-z0-9]+):`, 'gm'))];
  return new Map(matches.map((match, index) => [
    match[1], source.slice(match.index, matches[index + 1]?.index ?? source.length),
  ]));
}
const [livePath, reviewedPath] = process.argv.slice(2);
const live = blocks(readFileSync(livePath, 'utf8'), 0);
const reviewed = blocks(readFileSync(reviewedPath, 'utf8'), 0);
const additions = {
  Parameters: ['EnableDispatchControl', 'EnableApplicationRunCreation', 'EnablePreIntentRecovery',
    'RunCreatorCodeKey', 'PrivateArtifactBucketName', 'RunLedgerTableName'],
  Conditions: ['HostedRunCreationEnabled', 'DispatchControlEnabled'],
  Resources: ['RunCreatorRole', 'RunCreatorFunction', 'RunCreatorIntegration',
    'DispatchControlRoute', 'DispatchControlPreflightRoute', 'DispatchControlPermission',
    'DispatchControlPreflightPermission'],
};
for (const [section, names] of Object.entries(additions)) {
  const current = live.get(section) ?? `${section}:\n`;
  const existing = blocks(current, 2);
  const available = blocks(reviewed.get(section) ?? '', 2);
  const snippets = names.map(name => {
    if (existing.has(name) || !available.has(name)) throw new Error(`Unexpected ${section} entry ${name}`);
    return available.get(name).trimEnd();
  });
  live.set(section, current.trimEnd() + '\n' + snippets.join('\n\n') + '\n\n');
}
process.stdout.write([...live.values()].join(''));
