import {
  aiChatsParent,
  dataBrowser,
  core,
  classes,
  ai,
  canvas,
  forms,
} from '@tomic/react';
import { createForm } from './createForm';
import { registerBasicInstanceHandler } from '../useNewResourceUI';
import { DEFAULT_AICHAT_NAME } from '../../../AI/aiContstants';
import { sameDrive } from '../../../../helpers/driveSubjects';
import { fetchPrivateDriveSubject } from '../../../../helpers/privateDrive';

/**
 * These handlers do not show any UI / inputs when creating new instances.
 * This is where they can have hardcoded default values or custom logic.
 */
export const registerBasicInstanceHandlers = () => {
  registerBasicInstanceHandler(forms.classes.form, createForm);

  registerBasicInstanceHandler(
    dataBrowser.classes.folder,
    async (parent, createAndNavigate) => {
      await createAndNavigate(
        dataBrowser.classes.folder,
        {
          [core.properties.name]: 'Folder',
          [dataBrowser.properties.displayStyle]: classes.displayStyles.list,
        },
        {
          parent,
        },
      );
    },
  );

  registerBasicInstanceHandler(
    dataBrowser.classes.chatroom,
    async (parent, createAndNavigate) => {
      await createAndNavigate(
        dataBrowser.classes.chatroom,
        {
          [core.properties.name]: 'ChatRoom',
        },
        {
          parent,
        },
      );
    },
  );

  registerBasicInstanceHandler(
    dataBrowser.classes.document,
    async (parent, createAndNavigate) => {
      await createAndNavigate(
        dataBrowser.classes.document,
        {
          [core.properties.name]: 'Document',
        },
        {
          parent,
        },
      );
    },
  );

  registerBasicInstanceHandler(
    dataBrowser.classes.documentV2,
    async (parent, createAndNavigate) => {
      await createAndNavigate(
        dataBrowser.classes.documentV2,
        {
          [core.properties.name]: 'Document',
        },
        {
          parent,
        },
      );
    },
  );

  registerBasicInstanceHandler(
    dataBrowser.classes.meeting,
    async (parent, createAndNavigate) => {
      await createAndNavigate(
        dataBrowser.classes.meeting,
        { [core.properties.name]: 'Meeting' },
        { parent },
      );
    },
  );

  registerBasicInstanceHandler(
    canvas.classes.canvas,
    async (parent, createAndNavigate) => {
      await createAndNavigate(
        canvas.classes.canvas,
        {
          [core.properties.name]: 'Canvas',
        },
        {
          parent,
        },
      );
    },
  );

  registerBasicInstanceHandler(
    ai.classes.aiChat,
    async (parent, createAndNavigate, { store }) => {
      const agent = store.getAgent();
      const home = agent && (await fetchPrivateDriveSubject(store, agent));

      await createAndNavigate(
        ai.classes.aiChat,
        {
          [core.properties.name]: DEFAULT_AICHAT_NAME,
        },
        {
          parent:
            home && sameDrive(parent, home)
              ? await aiChatsParent(store, parent)
              : parent,
        },
      );
    },
  );
};
