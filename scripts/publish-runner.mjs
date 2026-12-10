#!/usr/bin/env node
import { main } from "./publish-runner/run.mjs";

process.exitCode = main(process.argv.slice(2));
