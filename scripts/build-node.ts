// Compiles src/ to dist/. Runs standalone (`npm run build:node`) and as the first stage
// of `npm run build`. Release tooling (scripts/build-server-dist.ts) calls this script
// too, so the incremental-cache guard in build-lib applies everywhere dist/ is built.
import { nodeBuildStage, runStages } from './build-lib.js';

process.exitCode = (await runStages([nodeBuildStage()])) ? 0 : 1;
