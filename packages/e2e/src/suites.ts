import { readiness, autoNext } from "./transitions.js";
import { bootstrap } from "./bootstrap.js";
import { navigation } from "./navigation.js";
import { defaults, addresses, failures } from "./addresses.js";
import { identities } from "./identities.js";
import { settings, confirmation } from "./forms.js";
import { pageUI } from "./page-ui.js";
import { membership, concurrent, superseded } from "./authority.js";
import { restart, memoryRestart, retries } from "./cluster.js";
import { background, exit, tabReload, tabClose, offline } from "./lifecycle.js";
import { weak, delayedRoles } from "./weak.js";
import { periodic } from "./periodic.js";
import { rejoinFull } from "./rejoin.js";
import { hold } from "./hold.js";
import { duplex, buffer } from "./duplex.js";
import {
  adminRoleAdmin,
  adminRoleOperator,
  adminRoleViewer,
} from "./admin-authorization.js";
import { adminAudit } from "./admin-audit.js";
import { adminAnnouncement } from "./admin-announcement.js";
import { announcementClients } from "./announcement-clients.js";
import { adminAuth } from "./admin-auth.js";
import { adminEvents } from "./admin-events.js";
import { adminGovernanceCancel } from "./admin-governance-cancel.js";
import { adminGovernanceClients } from "./admin-governance-clients.js";
import { adminGovernanceSingle } from "./admin-governance-single.js";
import { adminNavigation } from "./admin-navigation.js";
import { adminPages } from "./admin-pages.js";
import { adminRooms } from "./admin-rooms.js";
import { smoke } from "./smoke.js";
import type { Scenario } from "./runner.js";

// Domain commands and the full runner use exactly the same scenario lists.
export const suites = {
  smoke: [smoke("journey"), smoke("late-join")],
  pages: [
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
  resilience: [
    membership,
    concurrent,
    superseded,
    restart,
    memoryRestart,
    ...retries,
    background,
    exit,
    tabReload,
    tabClose,
    offline,
    rejoinFull,
    ...weak,
    periodic,
    ...delayedRoles,
    hold,
    ...duplex,
    buffer,
  ],
  admin: [
    adminAuth,
    adminNavigation,
    adminPages,
    adminRooms,
    adminEvents,
    adminAudit,
    adminRoleViewer,
    adminRoleOperator,
    adminRoleAdmin,
    adminGovernanceSingle,
    adminGovernanceCancel,
    adminGovernanceClients,
    adminAnnouncement,
    announcementClients,
  ],
} satisfies Record<string, Scenario[]>;
export type Domain = keyof typeof suites;
export const domains = Object.keys(suites) as Domain[];
