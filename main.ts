// Entrypoint shim: valid JavaScript in a .ts file, so it runs both
// under Node's type-stripping (`node main.ts`) and plain Node.
// All logic lives in main.mjs and runs on import.
import './main.mjs';
