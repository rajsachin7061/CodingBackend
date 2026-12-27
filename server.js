import { startAssessmentScheduler } from "./server/assessments.js";
/* eslint-env node */
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { isProduction, validateEnvironment } from "./server/environment.js";
import { handleApiRequest, verifyResendConnection } from "./server/apiHandler.js";
import { checkCompilerStartup } from "./server/compiler.js";
import { connectDb } from "./server/db.js";
import { startDailyChallengeScheduler } from "./server/dailyChallengeEmail.js";
import { startPaymentEmails } from "./server/paymentConfirmation.js";
import { handlePageRequest } from "./server/pageHandler.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
if (!isProduction()) dotenv.config({ path: path.join(__dirname, ".env"), quiet: true });
validateEnvironment();
const distPath = path.join(__dirname, "..", "CodingFrontend", "dist");
const port = Number(process.env.PORT) || 3002;

const server = http.createServer(async (request, response) => {
  const isApiHandled = await handleApiRequest(request, response);

  if (isApiHandled) {
    return;
  }

  handlePageRequest(request, response, distPath);
});

server.on("error", (error) => {
  if (error?.code === "EADDRINUSE") {
    console.error(`Port ${port} is already in use. Stop the old server or change PORT in backend/.env.`);
    return;
  }

  console.error("Server startup error.");
});

server.listen(port, () => {
  console.log(`Online Quiz running at http://localhost:${port}`);

  connectDb()
    .then(() => {
      console.log("Database connected successfully.");
      startPaymentEmails();
      startDailyChallengeScheduler();
      startAssessmentScheduler();
    })
    .catch(() => {
      console.error("Database connection error.");
    });

  verifyResendConnection()
    .then(() => {
      console.log("Resend mail configured successfully.");
    })
    .catch(() => {
      console.error("Resend mail configuration error.");
    });

  checkCompilerStartup()
    .then(({ ready, message }) => ready ? console.log(message) : console.warn(message))
    .catch(error => {
      console.error("Compiler unavailable.", error.diagnostic || "Run npm run compiler:check.");
    });
});
