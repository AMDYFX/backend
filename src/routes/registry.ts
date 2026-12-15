import { Router, type Router as RouterType } from "express";
import { getLogger } from "../lib/logger.js";
import { registryReader } from "../services/registryClient.js";
import { config } from "../config.js";
import { AppError } from "../lib/errors.js";

const router: RouterType = Router();

// GET /registry/status — public on-chain registry metadata + live resource count
router.get("/registry/status", async (_req, res) => {
  try {
    const tx = await registryReader.count();
    const resourceCount = Number(tx.result);

    const network = config.NETWORK.includes(":") ? config.NETWORK.split(":")[1]! : config.NETWORK;

    res.set("Cache-Control", "public, max-age=30");
    res.json({
      contractId: config.REGISTRY_CONTRACT_ID,
      network,
      resourceCount,
    });
  } catch (err) {
    getLogger().error({ err, event: "registry_status_failed" }, "GET /registry/status failed");
    throw new AppError("SERVICE_UNAVAILABLE", "Unable to fetch registry status. Please try again later.");
  }
});

export default router;