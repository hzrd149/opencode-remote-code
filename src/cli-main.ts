#!/usr/bin/env node
import { describeError, runCLI } from "./cli.js"

try {
  process.exitCode = await runCLI(process.argv.slice(2))
} catch (error) {
  console.error(`remote-opencode: ${describeError(error)}`)
  process.exitCode = 1
}
