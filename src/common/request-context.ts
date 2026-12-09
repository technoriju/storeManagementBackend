import { AsyncLocalStorage } from "async_hooks";
import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from "@nestjs/common";
import { Observable } from "rxjs";

/** Per-request context (who is acting), readable anywhere below the controller (audit AUD-01). */
export interface RequestContext {
  userId?: number | null;
}

export const requestContext = new AsyncLocalStorage<RequestContext>();

/** Audit rows produced inside a Prisma interactive transaction wait here until it commits. */
export const auditTxBuffer = new AsyncLocalStorage<{ rows: any[] }>();

/** Runs every handler inside a context carrying the authenticated user's id. */
@Injectable()
export class RequestContextInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    const req = context.switchToHttp().getRequest();
    const userId =
      req?.user?.id !== undefined && req?.user?.id !== null
        ? Number(req.user.id)
        : null;
    return new Observable((subscriber) => {
      requestContext.run({ userId }, () => {
        next.handle().subscribe(subscriber);
      });
    });
  }
}
