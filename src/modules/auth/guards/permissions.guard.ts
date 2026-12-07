import {
  Injectable,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { PERMISSIONS_KEY } from "../decorators/permissions.decorator";

@Injectable()
export class PermissionsGuard implements CanActivate {
  constructor(private reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const requiredPermissions = this.reflector.getAllAndOverride<string[]>(
      PERMISSIONS_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (!requiredPermissions || requiredPermissions.length === 0) {
      return true;
    }
    const { user } = context.switchToHttp().getRequest();
    if (!user || !user.permissions) {
      throw new ForbiddenException(
        "You do not have permission to perform this action",
      );
    }

    // Wildcard support: if user.permissions includes '*', grant access to all
    if (user.permissions.includes("*")) {
      return true;
    }

    // Each entry must be satisfied; "a|b" inside one entry means either permission is enough
    const ok = requiredPermissions.every((permission) =>
      permission.split("|").some((p) => user.permissions.includes(p.trim())),
    );
    if (!ok) {
      throw new ForbiddenException(
        `Missing permission: ${requiredPermissions.join(", ")}`,
      );
    }
    return true;
  }
}
