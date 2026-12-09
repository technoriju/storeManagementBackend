import { Logger } from "@nestjs/common";
import { randomBytes } from "crypto";

/**
 * JWT signing secret (audit SEC-04). There is no hard-coded fallback any more:
 * - production: JWT_SECRET must be set and at least 32 characters, otherwise the server refuses to start;
 * - other environments: a missing secret is replaced by a random one for this process (tokens stop
 *   working after a restart - users log in again) and a warning is logged.
 */
let generated: string | null = null;

export function resolveJwtSecret(
  value: string | undefined | null,
  nodeEnv = process.env.NODE_ENV,
): string {
  const logger = new Logger("JwtSecret");
  const secret = (value ?? "").trim();
  const production = nodeEnv === "production";
  if (secret.length >= 32) return secret;
  if (production) {
    throw new Error(
      "JWT_SECRET must be set to at least 32 characters in production",
    );
  }
  if (secret) {
    logger.warn(
      "JWT_SECRET is shorter than 32 characters; use a long random value",
    );
    return secret;
  }
  if (!generated) {
    generated = randomBytes(48).toString("hex");
    logger.warn(
      "JWT_SECRET is not set; using a random secret for this process (tokens reset on restart)",
    );
  }
  return generated;
}
