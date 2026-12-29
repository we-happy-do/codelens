import { loadWebConfigFromEnv } from "@/services/web/config";
loadWebConfigFromEnv({ ...process.env, NODE_ENV: "production" });
