import { isMainModule } from './main-module.js';
import { runCommand } from './application/command-runner.js';
import { handleRequest, parseServerArgs, runServer } from './interfaces/http/server.js';

export { handleRequest, parseServerArgs, runServer };
export type { ServerArgs } from './interfaces/http/server.js';

function main(argv: string[] = process.argv.slice(2)): void {
  runServer(parseServerArgs(argv));
}

export { main };

if (isMainModule(import.meta.url)) {
  void runCommand(main);
}
