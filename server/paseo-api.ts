/**
 * Local stand-in for the `PaseoApi` type from `@getpaseo/client`.
 *
 * That package is a devDependency of the plugin, so it is absent when the
 * Paseo daemon bundles the server entry, and the bundler refuses to resolve
 * the type import. The type is erased at runtime, so a local alias keeps the
 * bundle self-contained without changing behaviour.
 */
export type PaseoApi = any;
