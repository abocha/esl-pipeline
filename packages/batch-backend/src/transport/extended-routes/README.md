# Extended Route Modules

[Registration](../extended-routes.ts) owns order and shared dependencies. Follow the called module through nested registrations before changing a guard. Teacher student routes authorize a workspace and student. The [learner portal](../student-portal-routes.ts) uses its own session and enrollment. Never accept teacher credentials or a client-supplied workspace as a substitute there.

Ownership guidelines:

- Keep route paths, auth guards, and response contracts behaviorally identical unless a feature change explicitly requires otherwise.
- Place shared context/types in `context.ts`.
- Keep provider-cache fingerprint logic in [the cache policy](recording-provider-cache.ts). A matching media digest alone cannot establish request compatibility.
- Prefer adding new handlers in the closest domain module instead of growing cross-domain helpers.
