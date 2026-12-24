import { checkIsolatedRedis } from "./redis.js";

const url = process.env.REDIS_URL;
if (!url) throw Error("Missing CI Redis service URL");
await checkIsolatedRedis(url);
