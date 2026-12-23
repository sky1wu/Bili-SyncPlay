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
import { verifyAdminScope } from "./operations.js";
import { matrix } from "./runner.js";

await matrix(
  [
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
  verifyAdminScope,
);
