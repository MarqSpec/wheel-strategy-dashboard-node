import { Navigate } from "react-router";

// `/` opens Positions. Replace, so Back does not return to an address with no tab.
export function OpenPositions() {
  return <Navigate to="/positions" replace />;
}
