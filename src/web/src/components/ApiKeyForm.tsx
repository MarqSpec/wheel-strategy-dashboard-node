import { Form } from "react-router";

// Asks for the one API key every tab presents (D-17). It is stored once, and a reload keeps it.

export function ApiKeyForm({ message }: { message?: string }) {
  return (
    <Form method="post" className="api-key" aria-label="Enter your API key">
      <input type="hidden" name="intent" value="api-key" />
      <p>
        <label htmlFor="api-key">API key</label>
        <input id="api-key" name="apiKey" type="password" autoComplete="off" required />
      </p>
      {message && <p role="alert">{message}</p>}
      <p className="note">One key for every tab. A reload keeps it.</p>
      <button type="submit">Use key</button>
    </Form>
  );
}
