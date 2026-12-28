import type { IAuthRequest } from "@/routes";
import Service from "./service";
import {
  throwErrorOnValidation,
  throwForbiddenError,
  throwUnauthorizedError,
} from "@/utils/error";

// Thin controllers: pull from req, delegate to Service.
// createdBy-style ownership is NOT read from body anywhere —
// services take request.user.id explicitly.
const signup = async (req: IAuthRequest) => Service.signup(req.body);

const login = async (req: IAuthRequest) => Service.login(req.body);

const emailLookup = async (req: IAuthRequest) => Service.emailLookup(req.body);

const oauthGoogle = async (req: IAuthRequest) => Service.oauthGoogle(req.body.idToken);

const me = async (req: IAuthRequest) => {
  const userId = Number(req.user?.id);
  if (!userId || isNaN(userId)) throw throwUnauthorizedError("Login required");
  return Service.me(userId);
};

const list = async (req: IAuthRequest) => Service.list(req.user, req?.query);

const show = async (req: IAuthRequest) => {
  const { id } = req.params ?? {};
  const targetId = Number(id);
  if (!id || !Number.isInteger(targetId) || targetId <= 0) {
    throw throwErrorOnValidation("Invalid ID");
  }
  const viewerId = Number(req.user?.id);
  if (!req.user || !Number.isInteger(viewerId) || viewerId <= 0) {
    throw throwUnauthorizedError("Login required");
  }
  if (req.user.role !== "admin" && viewerId !== targetId) {
    throw throwForbiddenError("You can only access your own user profile");
  }
  return Service.show(req.user, targetId);
};

export default { signup, login, emailLookup, oauthGoogle, me, list, show };
