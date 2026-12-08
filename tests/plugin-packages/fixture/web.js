import { createElement } from "react";
import { manifest } from "./manifest.js";
export const webModule = {
  manifest,
  title: "Customer notes",
  description: "Independently installed customer capability",
  component: () =>
    createElement(
      "section",
      null,
      createElement("h1", null, "Independent notes plugin"),
      createElement(
        "p",
        null,
        "This page was installed from a separate plugin package.",
      ),
    ),
};
