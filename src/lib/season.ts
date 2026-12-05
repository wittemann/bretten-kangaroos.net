// Training seasons: winter (hall) November to February, summer March to October.
export type Season = "sommer" | "winter";

export const seasonOf = (date: Date = new Date()): Season => {
  const month = date.getMonth();
  return month >= 2 && month <= 9 ? "sommer" : "winter";
};

// A slot without season counts for both; the season name starts the free text field
export const slotsFor = <T extends { season?: string }>(training: T[], season: Season): T[] =>
  training.filter((slot) => !slot.season || slot.season.toLowerCase().startsWith(season));
