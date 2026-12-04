#!/usr/bin/env node
import * as z from 'zod/mini';
import { registerNag } from '../lib/nag.ts';
import { buildApp } from '../lib/proxyloom-app.ts';

// The CLI passes `-c key=value` and cdk.json's context to the app as this JSON object.
const context = z.parse(z.record(z.string(), z.unknown()), JSON.parse(process.env['CDK_CONTEXT_JSON'] ?? '{}'));
// The app synthesizes itself when the process ends; the nag pack must be registered before that.
registerNag(buildApp(context));
