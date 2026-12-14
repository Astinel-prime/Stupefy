import type { Command } from "commander";

/**
 * Registers all CLI subcommands on the root Commander program.
 *
 * @param program - The root Commander program instance.
 */
export function registerCommands(program: Command): void {
  // Future commands such as init, build, and dev will be registered here.

  program
    .command("*", { hidden: true })
    .argument("<commandName>")
    .action((commandName: string) => {
      program.error(`error: unknown command '${commandName}'`);
    });
}
