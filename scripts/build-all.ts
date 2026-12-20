// Runs the whole build: server/CLI (dist/), GUI (gui/dist) and web client
// (distribution/web, or VIBESHARE_WEB_OUT). Replaces the old sequential
// `build:node && build:gui && build:web` chain. The server compile overlaps the GUI
// type-check. Both bundles wait for the server compile and the GUI type-check before
// they start, so a failed compile or type-check never publishes a fresh GUI or web
// bundle; once those gates pass, the GUI and web bundles run in parallel. Web output
// is built once (the old chain type-checked the GUI twice).
import { guiBundleStage, guiTypecheckStage, nodeBuildStage, runStages, webOutDir, webStages } from './build-lib.js';

const gates = ['build:node'];
const stages = [
  nodeBuildStage(),
  guiTypecheckStage(),
  guiBundleStage(gates),
  ...webStages(webOutDir(), gates),
];
process.exitCode = (await runStages(stages)) ? 0 : 1;
