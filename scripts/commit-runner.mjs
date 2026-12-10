#!/usr/bin/env node
import { main } from "./commit-runner/run.mjs";

process.exitCode = await main(process.argv.slice(2));
