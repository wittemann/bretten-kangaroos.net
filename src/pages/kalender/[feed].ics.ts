// Subscription feeds: /kalender/<team>.ics for each BSM team, /kalender/alle.ics
// and the home games of all teams, /kalender/heimspiele.ics
import type { APIRoute } from "astro";
import { isHomeGame, teams } from "@/lib/bsm";
import { calendar, gamesFor, icsResponse } from "@/lib/calendar";

export function getStaticPaths() {
  return [
    ...teams.map(({ slug, name }) => ({ params: { feed: slug }, props: { team: slug, name, home: false } })),
    { params: { feed: "alle" }, props: { team: undefined, name: "alle Teams", home: false } },
    { params: { feed: "heimspiele" }, props: { team: undefined, name: "Heimspiele", home: true } },
  ];
}

export const GET: APIRoute = ({ props, site }) =>
  icsResponse(
    calendar(
      `Bretten Kangaroos – ${props.name}`,
      gamesFor(props.team).filter((game) => !props.home || isHomeGame(game)),
      site!.origin,
    ),
  );
