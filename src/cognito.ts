import { CognitoJwtVerifier } from 'aws-jwt-verify';
import {
    CognitoIdentityProviderClient,
    AdminCreateUserCommand,
    AdminGetUserCommand,
    AdminDisableUserCommand,
    AdminEnableUserCommand,
    AdminUserGlobalSignOutCommand,
    AdminSetUserPasswordCommand,
    UserNotFoundException,
    type AttributeType,
} from '@aws-sdk/client-cognito-identity-provider';

/**
 * Amazon Cognito does the sign-in: passwords, forced password change,
 * two-factor codes, forgot-password and invite emails. This API only
 *  - checks the ID token the browser sends (aws-jwt-verify), and
 *  - creates / disables Cognito users when a manager manages staff.
 * The user pool must use "email" as the sign-in name.
 */
const USER_POOL_ID = process.env.COGNITO_USER_POOL_ID;
const CLIENT_ID = process.env.COGNITO_CLIENT_ID;
if (!USER_POOL_ID || !CLIENT_ID) {
    console.error('COGNITO_USER_POOL_ID and COGNITO_CLIENT_ID must be set in .env');
    process.exit(1);
}

/** Checks the token's signature (against the pool's public keys), expiry, issuer and app client. */
export const idTokenVerifier = CognitoJwtVerifier.create({
    userPoolId: USER_POOL_ID,
    clientId: CLIENT_ID,
    tokenUse: 'id',
});

// The region is the start of the pool id, e.g. 'eu-west-1_AbC123'.
// AWS credentials come from the EC2 instance's IAM role (or `aws login` on a laptop).
const cognito = new CognitoIdentityProviderClient({ region: USER_POOL_ID.split('_')[0] });

const subOf = (attributes: AttributeType[] = []) => attributes.find(a => a.Name === 'sub')?.Value ?? null;

/** The Cognito user id ("sub") for an email, or null if there is no such user. */
export async function findCognitoUser(email: string): Promise<string | null> {
    try {
        const user = await cognito.send(new AdminGetUserCommand({ UserPoolId: USER_POOL_ID, Username: email }));
        return subOf(user.UserAttributes);
    } catch (error) {
        if (error instanceof UserNotFoundException) return null;
        throw error;
    }
}

/**
 * Creates a Cognito user. Cognito emails them a temporary password and makes them
 * choose their own (and set up two-factor, if the pool requires it) on first sign-in.
 * Returns the new user's sub.
 */
export async function inviteCognitoUser(email: string): Promise<string> {
    const result = await cognito.send(new AdminCreateUserCommand({
        UserPoolId: USER_POOL_ID,
        Username: email,
        UserAttributes: [
            { Name: 'email', Value: email },
            { Name: 'email_verified', Value: 'true' },   // the manager entered it, so allow password reset by email
        ],
        DesiredDeliveryMediums: ['EMAIL'],
    }));
    const sub = subOf(result.User?.Attributes);
    if (!sub) throw new Error('Cognito did not return a user id');
    return sub;
}

/** Turns sign-in on or off. Turning it off also signs them out everywhere. */
export async function setCognitoUserEnabled(email: string, enabled: boolean): Promise<void> {
    const params = { UserPoolId: USER_POOL_ID, Username: email };
    if (enabled) {
        await cognito.send(new AdminEnableUserCommand(params));
    } else {
        await cognito.send(new AdminDisableUserCommand(params));
        await cognito.send(new AdminUserGlobalSignOutCommand(params));
    }
}

/**
 * For test data only: creates a Cognito user with a known, permanent password
 * and sends no email. They still set up MFA the first time they sign in.
 * Returns the new user's sub.
 */
export async function createTestCognitoUser(email: string, password: string): Promise<string> {
    const result = await cognito.send(new AdminCreateUserCommand({
        UserPoolId: USER_POOL_ID,
        Username: email,
        UserAttributes: [
            { Name: 'email', Value: email },
            { Name: 'email_verified', Value: 'true' },
        ],
        MessageAction: 'SUPPRESS',   // no invite email
    }));
    await cognito.send(new AdminSetUserPasswordCommand({
        UserPoolId: USER_POOL_ID, Username: email, Password: password, Permanent: true,
    }));
    const sub = subOf(result.User?.Attributes);
    if (!sub) throw new Error('Cognito did not return a user id');
    return sub;
}
