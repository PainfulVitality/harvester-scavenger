export class AuthorityError extends Error {}

/** Capture who may commit this operation, and recheck after asynchronous work. */
export function authorityGuard() {
  const user = game.user;
  const settings = game.settings;
  const gm = game.users?.activeGM;
  return () => {
    if (game.ready === false || !game.user?.isGM || game.user !== user || game.settings !== settings
      || !game.users?.activeGM?.isSelf || game.users.activeGM.id !== gm?.id) {
      throw new AuthorityError("The active GM changed or is unavailable. Please try again.");
    }
  };
}
