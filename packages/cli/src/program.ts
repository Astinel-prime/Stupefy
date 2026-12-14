#!/usr/bin/env node

import { Command } from "commander";
import { readFileSync } from "node:fs";
import { registerCommands } from "./commands/index.js";

/**
 * Creates and configures the Stupefy CLI program.
 *
 * @returns Configured Commander program.
 */
export function createProgram(): Command {
  const packageJsonPath = new URL("../package.json", import.meta.url);

  const packageJson: unknown = JSON.parse(readFileSync(packageJsonPath, "utf-8"));

  if (
    typeof packageJson !== "object" ||
    packageJson === null ||
    !("version" in packageJson) ||
    typeof packageJson.version !== "string"
  ) {
    throw new Error("Invalid package.json: version is missing.");
  }

  const program = new Command();

  program
    .name("stupefy")
    .description("A CLI tool for Stupefy")
    .version(packageJson.version, "-V, --version");

  program.addHelpText("beforeAll", "\nWelcome to Stupefy!\n");

  registerCommands(program);
  program.on("command:*", (operands: string[]) => {
    program.error(`error: unknown command '${operands[0]}'`);
  });

  return program;
}
