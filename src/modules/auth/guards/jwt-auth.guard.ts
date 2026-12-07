import { Injectable, UnauthorizedException } from "@nestjs/common";
import { AuthGuard } from "@nestjs/passport";

@Injectable()
export class JwtAuthGuard extends AuthGuard("jwt") {
  handleRequest(err: any, user: any, info: any) {
    if (err || !user) {
      // Dev-only bypass, now opt-in. It used to apply whenever NODE_ENV was not "production",
      // so an unauthenticated request was treated as admin by default (audit SEC-00).
      const devBypass =
        process.env.NODE_ENV !== "production" &&
        String(process.env.AUTH_DEV_BYPASS ?? "")
          .trim()
          .toLowerCase() === "true";
      if (devBypass) {
        return {
          id: 1,
          username: "admin",
          email: "admin@pos.local",
          role: "admin",
          permissions: ["*"],
          companyId: 1,
          branchId: 1,
        };
      }
      const message =
        info?.message ||
        (info instanceof Error ? info.message : undefined) ||
        "Unauthorized";
      throw err || new UnauthorizedException(message);
    }
    return user;
  }
}
