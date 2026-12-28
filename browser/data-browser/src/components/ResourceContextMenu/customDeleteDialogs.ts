import { DeleteTableDialog } from '@tomic/table-page/TablePage/DeleteTableDialog';
import { forms, dataBrowser, server } from '@tomic/react';
import { registerDeleteDialog } from '@tomic/resource-ui/components/ResourceContextMenu/deleteDialogRegistry';
import { DeleteDriveResourceDialog } from '../Drives/DeleteDriveDialog';
import { DeleteFormDialog } from '../../chunks/FormBuilder/DeleteFormDialog';

export const registerCustomDeleteDialogs = () => {
  registerDeleteDialog(forms.classes.form, DeleteFormDialog);
  registerDeleteDialog(server.classes.drive, DeleteDriveResourceDialog);
  registerDeleteDialog(dataBrowser.classes.table, DeleteTableDialog);
};
