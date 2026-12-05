// A stand-in desktop process for the SIGKILL test: starts a server, prints its pid, then waits.
import { launch } from './support';

const [dir, port] = process.argv.slice(2);
void launch(dir!, Number(port)).then(backend => {
  process.stdout.write(JSON.stringify({ pid: backend.pid }) + '\n');
  setInterval(() => undefined, 60_000);
});
