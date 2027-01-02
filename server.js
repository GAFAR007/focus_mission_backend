/**
 * WHAT:
 * server.js bootstraps database connection, HTTP listener startup, and
 * background reliability workers.
 * WHY:
 * Result email delivery uses retry semantics, so worker startup must happen
 * once after a successful DB connection.
 * HOW:
 * Check production release evidence, connect MongoDB, start the retry worker,
 * then bind the Express app.
 */
require("dotenv").config();

// WHY: Direct Render startup must enforce the same guard as npm start, before
// touching production data or accepting requests. Development never bumps versions.
if (process.env.NODE_ENV === 'production' || process.env.RENDER) {
  require('./src/utils/releaseGuard').checkRelease();
}

const app = require("./src/app");
const connectDB = require("./src/config/db");
const { startResultEmailRetryWorker } = require("./src/services/result.service");

const PORT = Number(process.env.PORT) || 4000;

async function startServer() {
  await connectDB();
  if (require("mongoose").connection.readyState === 1) {
    await require("./src/services/school.service").migrateCurrentSchool();
    await require("./src/services/pong.service").migrateProfiles();
  }
  startResultEmailRetryWorker();

  // Owner-authorized, single-school pilot. An emergency environment switch
  // disables Cash Quest without disabling teaching/learning or changing data.
  const server = require("node:http").createServer(app);
  if ((process.env.NODE_ENV === "production" || process.env.RENDER) && process.env.CASH_QUEST_ENABLED !== "false") {
    try {
      const school=await require("./src/services/school.service").currentSchool();
      const allowlist=[String(school._id)];
      const origins=String(process.env.CLIENT_ORIGIN||"").split(",").map(s=>s.trim()).filter(Boolean).map(s=>new URL(s).origin);
      if(!origins.length)throw new Error("Cash Quest requires explicit frontend origins.");
      // Ensure the completed-only 30-day retention index exists before access.
      await require("./src/models/CashQuestMatch").createIndexes();
      await require("./src/models/CashQuestTeacherPin").createIndexes();
      await require("./src/models/CashQuestAccess").createIndexes();
      const runtime=require("./src/services/cashQuest/runtime.cjs").makeRuntime(server,{origins,autoEnd:true});
      app.locals.cashQuestRouter=require("./src/routes/cashQuest.routes")(runtime,{schools:allowlist});
      console.log("Cash Quest school pilot available (six seats; completed games expire after 30 days).");
    } catch(error) {
      console.error("Cash Quest remains unavailable; learning routes continue.",error.name);
    }
  }
  server.listen(PORT, () => {
    console.log(`Focus Mission backend listening on port ${PORT}`);
  });
}

startServer().catch((error) => {
  console.error("Failed to start server", error);
  process.exit(1);
});
