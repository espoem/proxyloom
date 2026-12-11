// Preloaded with `node --import`: Node resolves, loads and links the entry's whole import graph as it would in a
// workflow step, then the first repository module throws LINKED_ONLY before its body runs. A missing file, a `.js`
// specifier that only Vite maps to `.ts`, or a missing named export fails at link time, before any code runs.
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';

const LINKED_ONLY = 'LINKED_ONLY';

const root = pathToFileURL(process.cwd()).href;

registerHooks({
	load(url, context, nextLoad) {
		const loaded = nextLoad(url, context);
		const ours = url.startsWith(`${root}/`) && !url.includes('/node_modules/');
		if (!ours || (loaded.format !== 'module' && loaded.format !== 'module-typescript')) return loaded;
		return { ...loaded, source: `throw new Error(${JSON.stringify(LINKED_ONLY)});\n${String(loaded.source)}` };
	},
});
