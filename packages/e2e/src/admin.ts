import { adminAudit } from "./admin-audit.js";
import { adminAuth } from "./admin-auth.js";
import { adminEvents } from "./admin-events.js";
import { adminNavigation } from "./admin-navigation.js";
import { adminPages } from "./admin-pages.js";
import { adminRooms } from "./admin-rooms.js";
import { verifyAdminScope } from "./operations.js";
import { matrix } from "./runner.js";

await matrix(
  [adminAuth, adminNavigation, adminPages, adminRooms, adminEvents, adminAudit],
  verifyAdminScope,
);
