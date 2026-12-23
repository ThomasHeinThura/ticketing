import { createContext, type ReactNode, useContext } from "react";

const ScrollOwnerContext = createContext(false);

/** Marks that an ancestor owns scrolling, so nested page frames do not create a second scroller. */
function ScrollOwnerProvider({ children }: { children: ReactNode }) {
  return (
    <ScrollOwnerContext.Provider value={true}>
      {children}
    </ScrollOwnerContext.Provider>
  );
}

function useHasScrollOwner() {
  return useContext(ScrollOwnerContext);
}

export { ScrollOwnerProvider, useHasScrollOwner };
