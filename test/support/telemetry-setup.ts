import { installMemoryGridDb } from './memory-griddb';

// Every spec file starts with an empty in-memory GridDB behind `telemetry`, as every
// process in production starts with GridDB behind it (D65). Jest gives each file its own
// module registry, so nothing carries over from one file to the next.
installMemoryGridDb();
