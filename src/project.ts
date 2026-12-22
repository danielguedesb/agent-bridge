/** The project that this build belongs to. A fork sets it once, in package.json. */
const manifest = require("../package.json") as { version: string; repository: { url: string } };

/** The installed version. The bundler writes it into the build. */
export const VERSION = manifest.version;

/** The project's address, such as https://github.com/owner/name. */
export const PROJECT_URL = manifest.repository.url.replace(/\.git$/, "");

/** Its GitHub owner and name, such as owner/name. */
export const PROJECT = new URL(PROJECT_URL).pathname.slice(1);
