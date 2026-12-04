// Exercise the production broker's process ownership without OS sandbox setup.
const runtime = `export const SandboxManager = {
  async initialize() {},
  async wrapWithSandboxArgv(command) { return {argv: ['/bin/bash', '-c', command], env: process.env}; },
  cleanupAfterCommand() {},
  async reset() {},
};`;
export function resolve(specifier, context, nextResolve) {
  if (specifier === '@anthropic-ai/sandbox-runtime') {
    return {url: 'data:text/javascript,' + encodeURIComponent(runtime), shortCircuit: true};
  }
  return nextResolve(specifier, context);
}
