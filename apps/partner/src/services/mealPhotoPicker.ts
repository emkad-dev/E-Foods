import * as ImagePicker from 'expo-image-picker';

export type MealPhotoSource = 'camera' | 'library';

export type MealPhotoPickResult =
  | { status: 'picked'; uri: string }
  | { status: 'canceled' }
  | { status: 'denied'; source: MealPhotoSource; canAskAgain: boolean };

// Matches the store-details picker; the real size cap is applied afterwards by
// uploadRestaurantAsset's imageBudget ladder, whichever source the photo came
// from.
const PICKER_OPTIONS: ImagePicker.ImagePickerOptions = {
  allowsEditing: true,
  aspect: [4, 3],
  mediaTypes: ['images'],
  quality: 0.84,
};

/**
 * Takes a meal photo with the camera or picks one from the gallery.
 *
 * On web (partner.feasty.com.ng) expo-image-picker's launchCameraAsync is a
 * hidden <input type="file" accept="image/*" capture="environment">, so a
 * phone browser opens its rear camera and a desktop browser falls back to a
 * file chooser; both permission calls resolve granted there.
 */
export const pickMealPhoto = async (source: MealPhotoSource): Promise<MealPhotoPickResult> => {
  // Partner builds before versionCode 21 strip CAMERA from the manifest, and an
  // over-the-air update can still bring this code to them: Android then refuses
  // (or the call throws) without ever showing a prompt. Treat that as a denial
  // that cannot be asked again, so the notice points to the Play update.
  let permission: { granted: boolean; canAskAgain: boolean };
  try {
    permission =
      source === 'camera'
        ? await ImagePicker.requestCameraPermissionsAsync()
        : await ImagePicker.requestMediaLibraryPermissionsAsync();
  } catch {
    return { status: 'denied', source, canAskAgain: false };
  }

  if (!permission.granted) {
    return { status: 'denied', source, canAskAgain: permission.canAskAgain };
  }

  const result =
    source === 'camera'
      ? await ImagePicker.launchCameraAsync({ ...PICKER_OPTIONS, cameraType: ImagePicker.CameraType.back })
      : await ImagePicker.launchImageLibraryAsync(PICKER_OPTIONS);

  const uri = result.canceled ? null : result.assets[0]?.uri;
  return uri ? { status: 'picked', uri } : { status: 'canceled' };
};

/** The notice copy for a refused permission. */
export const describeMealPhotoDenial = (source: MealPhotoSource, canAskAgain: boolean) => {
  if (source === 'camera') {
    return {
      title: 'Camera access blocked',
      message: canAskAgain
        ? 'Allow camera access to take a photo of this meal, or choose one from your gallery instead.'
        : 'Camera not available. Update FEASTY Partner from Google Play, or turn on camera access in your phone Settings. You can choose a photo from your gallery instead.',
    };
  }

  return {
    title: 'Photo access blocked',
    message: canAskAgain
      ? 'Allow photo access to choose a picture of this meal.'
      : 'Turn on photo access for FEASTY Partner in your phone Settings to choose meal photos.',
  };
};
