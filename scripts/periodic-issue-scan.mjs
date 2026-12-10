#!/usr/bin/env node
import { main } from "./periodic-scanner/launcher.mjs";

process.exitCode = main(process.argv.slice(2));
