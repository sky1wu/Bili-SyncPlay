import { verifyPageScope } from "./operations.js";
import { readiness, autoNext } from "./transitions.js";
import { bootstrap } from "./bootstrap.js";
import { navigation } from "./navigation.js";
import { defaults, addresses, failures } from "./addresses.js";
import { matrix } from "./runner.js";
import { identities } from "./identities.js";
import { settings, confirmation } from "./forms.js";
import { pageUI } from "./page-ui.js";

await matrix(
  [
    ...identities,
    settings,
    confirmation,
    pageUI,
    defaults,
    addresses,
    failures,
    navigation,
    bootstrap,
    ...readiness,
    autoNext,
  ],
  verifyPageScope,
);
