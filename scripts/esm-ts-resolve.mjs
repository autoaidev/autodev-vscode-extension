/**
 * Node's test runner loads the TypeScript sources in place. Production files
 * import each other without an extension (`./oauthClient`), which Node's ESM
 * loader will not resolve. Rewrite those relative specifiers to `.ts`.
 */
export async function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith('./') || specifier.startsWith('../')) {
    const slash = specifier.lastIndexOf('/');
    const base = slash >= 0 ? specifier.slice(slash + 1) : specifier;
    if (base && !base.includes('.')) {
      return nextResolve(`${specifier}.ts`, context);
    }
  }
  return nextResolve(specifier, context);
}
