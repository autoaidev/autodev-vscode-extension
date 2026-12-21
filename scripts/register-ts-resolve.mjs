import { register } from 'node:module';

register('./esm-ts-resolve.mjs', { parentURL: import.meta.url });
