import { profileFieldsSchema } from "../instance/organisation-lifecycle";
import { z } from "../openapi";

export const allowedCustomerOrganisationFields = profileFieldsSchema.pick({
  name: true,
  key: true,
  defaultCustomerVisibility: true,
});
export const createCustomerOrganisationBody =
  allowedCustomerOrganisationFields.strict();
export const customerOrganisationEtagField = z.string().min(1).max(128);
export const patchCustomerOrganisationBody = allowedCustomerOrganisationFields
  .partial()
  .extend({ expectedProfileEtag: customerOrganisationEtagField })
  .strict();
export const customerOrganisationStatusBody = z
  .object({ expectedProfileEtag: customerOrganisationEtagField })
  .strict();
