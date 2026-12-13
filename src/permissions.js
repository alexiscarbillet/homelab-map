// Who may change what. Used by the server, which decides, and by the page, which hides the rest.
//
// Each visit has an owner: the traveler who added it for themselves, or "both" when it was added for
// the two at once. Travelers change their own marks and the visits added for both. On a visit the
// other one owns they can only add or remove themselves, never its date and notes.

export const otherTraveler = (me) => (me === "user1" ? "user2" : "user1");

// Why `me` may not turn `before` (a saved visit or null) into `after`; null when they may.
export function whyRefused(me, before, after) {
  if (!me) return "Your certificate is not linked to a traveler: you can only look.";
  const other = otherTraveler(me);
  const own = Boolean(after[me]);
  const others = Boolean(after[other]);
  if (!before?.[other]) {
    return others && !own ? "You can only add a place for yourself or for both of you." : null;
  }
  // From here the other traveler is on the saved visit.
  if (before.owner === "both") return null;
  if (!others) return "Only the other traveler can remove their own visit.";
  if (before.owner === other &&
      ((after.visitedOn || null) !== (before.visitedOn || null) || (after.notes || "") !== (before.notes || ""))) {
    return "Only the traveler who added this place can change its date and notes.";
  }
  return null;
}

// The owner to save with an allowed change that keeps at least one traveler.
export function ownerAfter(me, before, after) {
  if (after.user1 && after.user2) {
    return before && (before.owner === "both" || before[otherTraveler(me)]) ? before.owner : "both";
  }
  return after.user1 ? "user1" : "user2";
}
