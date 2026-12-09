import { ratelSandbox } from "@ratel-ai/eve/auth";
import { localDev } from "eve/channels/auth";
import { eveChannel } from "eve/channels/eve";

// ratelSandbox() admits the Ratel adapter of the image and lets it stub tools. Elsewhere it admits
// nobody, and localDev() keeps `eve dev` working.
export default eveChannel({ auth: [ratelSandbox(), localDev()] });
