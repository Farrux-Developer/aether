import { protectedRoute } from "@/lib/chat/server";
export const GET = protectedRoute(async (_, user) =>
  Response.json({ sub: user.id, username: user.username }),
);
