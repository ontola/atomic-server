import { config } from 'zod/v4/core';

// Even Zod's caught Function() probe reports a violation under our strict CSP.
// Configure it before the first object schema is constructed.
config({ jitless: true });
