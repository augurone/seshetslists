# DOM identity, accessibility, and analytics

Seshet’s Lists is a working example of a broader principle. The DOM keeps appearance, element identity, and the meaning of an action independently expressible.

- `id` identifies a specific element. Keep it unique within the document and stable when the same control is rendered again.
- `class` is for styling only.
- Native HTML supplies accessibility semantics. Use `aria-*` for accessible names, states, and relationships where needed.
- Use `data-*` as a last resort for component metadata. For example, the editor uses `data-image` to carry an image reference.

The view functions supply markup with stable IDs and accessible labels. The browser uses one DOM module to mount that markup and to build native elements such as image controls and notices. The module parses markup separately from plain text, which is inserted as text nodes.

The recipient approval button is a concrete example. Its ID pairs the approval action with the membership ID. Its accessible name identifies the recipient, and the decorative icon is hidden from assistive technology. Changing the icon or the button copy can leave the action and its target intact.

## What would demonstrate resilience

Restyle and relabel the control, then reorder or re-render the roster. The same pending membership should still have the same action identity. Mouse and keyboard activation should approve the same record. When the control disappears after approval, focus should land at a predictable place in the updated panel.

Measure the completed action at the point where the server acknowledges the change. A failed request should count zero times. A repeated request that finds the membership already approved should count zero additional times. The action name is sufficient for counting approvals. The accessible label contains a recipient address and stays in the interface.

The current experiment changes the application’s JavaScript dialect. This document describes the analytics hypothesis for a separate experiment.
