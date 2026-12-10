#!/usr/bin/env node
import { main } from "./issue-scanner/run.mjs";

process.exitCode = main(process.argv.slice(2));
