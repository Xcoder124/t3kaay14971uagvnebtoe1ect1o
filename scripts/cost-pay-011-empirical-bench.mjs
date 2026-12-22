// Retire the non-equivalent CP011 comparison. Keep its entrypoint portable.
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const run=fileURLToPath(new URL('../prehost/run.mjs',import.meta.url));
const result=spawnSync(process.execPath,[run,'empirical'],{stdio:'inherit'});
if(result.error)throw result.error;
process.exitCode=result.status??1;
