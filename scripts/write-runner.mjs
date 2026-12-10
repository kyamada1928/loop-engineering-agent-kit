#!/usr/bin/env node
import { main } from "./write-runner/run.mjs";

process.exitCode = await main(process.argv.slice(2));
