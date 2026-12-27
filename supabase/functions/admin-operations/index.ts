import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }
  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');

    if (!supabaseUrl || !supabaseServiceKey) {
      console.error('Missing environment variables: SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY');
      return new Response(JSON.stringify({ error: 'Missing environment configuration' }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const supabaseClient = createClient(supabaseUrl, supabaseServiceKey);

    const authHeader = req.headers.get('Authorization');
    if (!authHeader) {
      console.error('Missing Authorization header');
      return new Response(JSON.stringify({ error: 'Missing Authorization header' }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const token = authHeader.replace('Bearer ', '');

    // Verify the user is authenticated
    const { data: { user }, error: authError } = await supabaseClient.auth.getUser(token);
    if (authError || !user) {
      console.error('Auth error:', authError);
      return new Response(JSON.stringify({ error: 'Unauthorized', details: authError }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const requestBody = await req.json();
    const { operation, data } = requestBody;
    console.log(`[AdminOperation] ${operation} requested by ${user.id} (${user.email})`);
    console.log('Request data:', JSON.stringify(data));

    switch (operation) {
      case 'health_check':
        return new Response(JSON.stringify({ status: 'healthy', timestamp: new Date().toISOString() }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        })

      case 'check_admin_exists':
        try {
          // Check if any admin exists (using service role to bypass RLS)
          const { data: adminData, error: adminError } = await supabaseClient
            .from('admin_users')
            .select('id')
            .eq('is_active', true)
            .limit(1)

          if (adminError) {
            console.error('Error checking admin existence:', adminError)
            throw adminError
          }

          return new Response(JSON.stringify({
            adminExists: adminData && adminData.length > 0
          }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          })
        } catch (error) {
          console.error('Error checking admin existence:', error)
          return new Response(JSON.stringify({ error: 'Failed to check admin existence' }), {
            status: 500,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          })
        }

      case 'list_users':
        try {
          // First check if user is admin (simplified check)
          const { data: adminData, error: adminError } = await supabaseClient
            .from('admin_users')
            .select('*')
            .eq('user_id', user.id)
            .eq('is_active', true)
            .maybeSingle()

          if (adminError) {
            console.error('Admin check error:', adminError)
            return new Response(JSON.stringify({ error: 'Admin verification failed' }), {
              status: 500,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            })
          }

          if (!adminData) {
            console.error('User is not admin:', user.id)
            return new Response(JSON.stringify({ error: 'Admin access required' }), {
              status: 403,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            })
          }

          // Fetch ALL users using pagination (listUsers defaults to 50 per page)
          let rawUsers: any[] = [];
          let page = 1;
          const perPage = 1000;
          while (true) {
            const { data: authUsers, error: usersError } = await supabaseClient.auth.admin.listUsers({ page, perPage });
            if (usersError) {
              console.error('List users error:', usersError);
              throw usersError;
            }
            const batch = authUsers?.users || [];
            rawUsers = rawUsers.concat(batch);
            console.log(`Fetched page ${page}: ${batch.length} users (total so far: ${rawUsers.length})`);
            if (batch.length < perPage) break; // Last page reached
            page++;
          }

          const userIds = rawUsers.map(u => u.id)
          console.log(`Processing ${rawUsers.length} users with IDs:`, userIds)

          // Fetch profiles, scripts, and logs in parallel with error handling
          const [profilesResult, scriptsResult, logsResult] = await Promise.all([
            supabaseClient.from('profiles').select('*').in('id', userIds),
            supabaseClient.from('scripts').select('user_id').in('user_id', userIds),
            supabaseClient.from('ai_usage_logs').select('user_id').in('user_id', userIds)
          ])

          if (profilesResult.error) console.error('Profiles query error:', profilesResult.error)
          if (scriptsResult.error) console.error('Scripts query error:', scriptsResult.error)
          if (logsResult.error) console.error('Logs query error:', logsResult.error)

          const profiles = profilesResult.data || []
          const scripts = scriptsResult.data || []
          const aiLogs = logsResult.data || []

          console.log(`Found: ${profiles.length} profiles, ${scripts.length} scripts, ${aiLogs.length} logs`)

          // Map counts with explicit string keys to avoid type issues
          const scriptCounts: Record<string, number> = {}
          scripts.forEach((s: any) => {
            if (s.user_id) scriptCounts[s.user_id] = (scriptCounts[s.user_id] || 0) + 1
          })

          const aiUsageCounts: Record<string, number> = {}
          aiLogs.forEach((l: any) => {
            if (l.user_id) aiUsageCounts[l.user_id] = (aiUsageCounts[l.user_id] || 0) + 1
          })

          const profileMap: Record<string, any> = {}
          profiles.forEach((p: any) => {
            if (p.id) profileMap[p.id] = p
          })

          // Merge data
          const enrichedUsers = rawUsers.map(authUser => {
            const userId = authUser.id
            const profile = profileMap[userId] || null

            return {
              ...authUser,
              profile: profile,
              stats: {
                scripts_count: scriptCounts[userId] || 0,
                total_ai_usage: aiUsageCounts[userId] || 0
              }
            }
          })

          return new Response(JSON.stringify({
            users: enrichedUsers,
            _debug: {
              profileCount: profiles.length,
              scriptCount: scripts.length,
              logCount: aiLogs.length,
              userIds: userIds
            }
          }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          })
        } catch (error: any) {
          console.error('Error listing users:', error)
          return new Response(JSON.stringify({ error: 'Failed to list users', details: error.message }), {
            status: 500,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          })
        }

      case 'update_user_credits':
        try {
          // First check if user is admin
          const { data: adminCheck, error: adminCheckError } = await supabaseClient
            .from('admin_users')
            .select('*')
            .eq('user_id', user.id)
            .eq('is_active', true)
            .maybeSingle()

          if (adminCheckError || !adminCheck) {
            return new Response(JSON.stringify({ error: 'Admin access required' }), {
              status: 403,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            })
          }

          const { userId, credits } = data
          const { error: updateError } = await supabaseClient
            .from('profiles')
            .update({ ai_credits: credits })
            .eq('id', userId)

          if (updateError) throw updateError

          return new Response(JSON.stringify({ success: true }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          })
        } catch (error) {
          console.error('Error updating user credits:', error)
          return new Response(JSON.stringify({ error: 'Failed to update user credits' }), {
            status: 500,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          })
        }

      case 'bulk_grant_credits':
        try {
          // First check if user is admin
          const { data: adminCheck, error: adminCheckError } = await supabaseClient
            .from('admin_users')
            .select('*')
            .eq('user_id', user.id)
            .eq('is_active', true)
            .maybeSingle()

          if (adminCheckError || !adminCheck) {
            return new Response(JSON.stringify({ error: 'Admin access required' }), {
              status: 403,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            })
          }

          const { credits } = data
          const { error: updateError } = await supabaseClient
            .rpc('bulk_update_credits', { credit_amount: credits })

          if (updateError) throw updateError

          return new Response(JSON.stringify({ success: true }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          })
        } catch (error) {
          console.error('Error bulk granting credits:', error)
          return new Response(JSON.stringify({ error: 'Failed to bulk grant credits' }), {
            status: 500,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          })
        }

      case 'create_subscription':
        try {
          // First check if user is admin
          const { data: adminCheck, error: adminCheckError } = await supabaseClient
            .from('admin_users')
            .select('*')
            .eq('user_id', user.id)
            .eq('is_active', true)
            .maybeSingle()

          if (adminCheckError || !adminCheck) {
            return new Response(JSON.stringify({ error: 'Admin access required' }), {
              status: 403,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            })
          }

          const { email, tier } = data
          const { error: subError } = await supabaseClient
            .from('subscribers')
            .insert({
              email,
              subscription_tier: tier,
              subscribed: true,
              subscription_end: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString()
            })

          if (subError) throw subError

          return new Response(JSON.stringify({ success: true }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          })
        } catch (error) {
          console.error('Error creating subscription:', error)
          return new Response(JSON.stringify({ error: 'Failed to create subscription' }), {
            status: 500,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          })
        }

      case 'get_system_stats':
        try {
          // First check if user is admin
          const { data: adminCheck, error: adminCheckError } = await supabaseClient
            .from('admin_users')
            .select('*')
            .eq('user_id', user.id)
            .eq('is_active', true)
            .maybeSingle()

          if (adminCheckError || !adminCheck) {
            return new Response(JSON.stringify({ error: 'Admin access required' }), {
              status: 403,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            })
          }

          // Get various system statistics
          const [usersCount, scriptsCount, subscriptionsCount, totalCredits] = await Promise.all([
            (async () => {
              let count = 0, pg = 1;
              while (true) {
                const { data } = await supabaseClient.auth.admin.listUsers({ page: pg, perPage: 1000 });
                const batch = data?.users || [];
                count += batch.length;
                if (batch.length < 1000) break;
                pg++;
              }
              return count;
            })(),
            supabaseClient.from('scripts').select('id', { count: 'exact' }).then(({ count }) => count || 0),
            supabaseClient.from('subscribers').select('id', { count: 'exact' }).then(({ count }) => count || 0),
            supabaseClient.from('profiles').select('ai_credits').then(({ data }) =>
              data?.reduce((sum, profile) => sum + (profile.ai_credits || 0), 0) || 0
            )
          ])

          return new Response(JSON.stringify({
            totalUsers: usersCount,
            totalScripts: scriptsCount,
            totalSubscriptions: subscriptionsCount,
            totalCredits: totalCredits
          }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          })
        } catch (error) {
          console.error('Error getting system stats:', error)
          return new Response(JSON.stringify({ error: 'Failed to get system stats' }), {
            status: 500,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          })
        }

      case 'get_admin_roles':
        try {
          const { data: roles, error: rolesError } = await supabaseClient
            .from('admin_roles')
            .select('*')
            .order('level', { ascending: false })

          if (rolesError) throw rolesError

          return new Response(JSON.stringify({ roles }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          })
        } catch (error) {
          console.error('Error getting admin roles:', error)
          return new Response(JSON.stringify({ error: 'Failed to get admin roles' }), {
            status: 500,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          })
        }

      case 'update_system_setting':
        try {
          // 1. Basic Admin Check
          const { data: adminCheck, error: adminCheckError } = await supabaseClient
            .from('admin_users')
            .select('*')
            .eq('user_id', user.id)
            .eq('is_active', true)
            .maybeSingle()

          if (adminCheckError || !adminCheck) {
            return new Response(JSON.stringify({ error: 'Admin access required' }), {
              status: 403,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            })
          }

          // 2. Sensitive Keys Super Admin Check
          const sensitiveKeys = [
            'openai_api_key',
            'anthropic_api_key',
            'xai_api_key',
            'deepseek_api_key',
            'active_ai_provider',
            'active_ai_model'
          ];
          const { key, value, description } = data;

          if (sensitiveKeys.includes(key)) {
            const { data: isSuper, error: superCheckError } = await (supabaseClient.rpc as any)('is_super_admin', {
              user_id: user.id
            });

            if (superCheckError || !isSuper) {
              return new Response(JSON.stringify({ error: 'Super Admin access required for sensitive keys' }), {
                status: 403,
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
              })
            }
          }

          // 3. Perform the update (Edge Function bypasses RLS so it can write the API keys)
          const { error: settingError } = await supabaseClient
            .from('system_settings')
            .upsert({
              key,
              value: typeof value === 'string' ? value : JSON.stringify(value),
              description: description || null
            })

          if (settingError) throw settingError

          return new Response(JSON.stringify({ success: true }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          })
        } catch (error: any) {
          console.error('Error updating system setting:', error)
          return new Response(JSON.stringify({ error: 'Failed to update system setting', message: error.message }), {
            status: 500,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          })
        }

      case 'get_api_key_status':
        try {
          // 1. Basic Admin Check
          const { data: adminCheck, error: adminCheckError } = await supabaseClient
            .from('admin_users')
            .select('*')
            .eq('user_id', user.id)
            .eq('is_active', true)
            .maybeSingle()

          if (adminCheckError || !adminCheck) {
            return new Response(JSON.stringify({ error: 'Admin access required' }), {
              status: 403,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            })
          }

          // 2. Fetch the keys using the service role (which bypasses the restricted RLS)
          const apiKeysToFetch = [
            'openai_api_key',
            'anthropic_api_key',
            'xai_api_key',
            'deepseek_api_key'
          ];

          const { data: settingsData, error: fetchError } = await supabaseClient
            .from('system_settings')
            .select('key, value')
            .in('key', apiKeysToFetch);

          if (fetchError) throw fetchError;

          // 3. Transform into a map of booleans (has value or not) - NEVER RETURN THE ACTUAL KEY
          const stausMap: Record<string, boolean> = {};

          // Initialize all to false
          apiKeysToFetch.forEach(k => { stausMap[k] = false; });

          // Update true if value exists and length > 5
          settingsData?.forEach(setting => {
            // Check if the value is a string with length > 5 (JSON empty strings are '""' which is length 2)
            stausMap[setting.key] = typeof setting.value === 'string' && setting.value.length > 5;
          });

          return new Response(JSON.stringify({ success: true, statuses: stausMap }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          })
        } catch (error: any) {
          console.error('Error fetching API key status:', error)
          return new Response(JSON.stringify({ error: 'Failed to check API keys', message: error.message }), {
            status: 500,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          })
        }

      case 'emergency_cleanup':
        try {
          // ONLY authorized super admins can run this
          const authorizedEmails = ['uploadakan@gmail.com', 'pelicanink2025@gmail.com'];
          if (!authorizedEmails.includes(user.email || '')) {
            return new Response(JSON.stringify({ error: 'Access denied. Emergency cleanup restricted.' }), {
              status: 403,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            })
          }

          console.log('EMERGENCY CLEANUP: Removing unauthorized admins...');

          // Delete anyone who isn't a hardcoded super admin
          const { error: deleteError, count } = await supabaseClient
            .from('admin_users')
            .delete({ count: 'exact' })
            .not('email', 'in', `(${authorizedEmails.join(',')})`);

          if (deleteError) throw deleteError;

          return new Response(JSON.stringify({ success: true, removedCount: count }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          })
        } catch (error: any) {
          console.error('Error during emergency cleanup:', error)
          return new Response(JSON.stringify({ error: 'Cleanup failed', message: error.message }), {
            status: 500,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          })
        }

      case 'get_analytics':
        try {
          // First check if user is admin
          const { data: adminCheck, error: adminCheckError } = await supabaseClient
            .from('admin_users')
            .select('*')
            .eq('user_id', user.id)
            .eq('is_active', true)
            .maybeSingle()

          if (adminCheckError || !adminCheck) {
            return new Response(JSON.stringify({ error: 'Admin access required' }), {
              status: 403,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            })
          }

          // Get analytics data
          const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString()

          const [recentUsers, aiUsage, scriptActivity] = await Promise.all([
            (async () => {
              let all: any[] = [], pg = 1;
              while (true) {
                const { data } = await supabaseClient.auth.admin.listUsers({ page: pg, perPage: 1000 });
                const batch = data?.users || [];
                all = all.concat(batch);
                if (batch.length < 1000) break;
                pg++;
              }
              return all.filter(u => u.last_sign_in_at && new Date(u.last_sign_in_at) > new Date(thirtyDaysAgo)).length;
            })(),
            supabaseClient.from('ai_usage_logs').select('*').gte('used_at', thirtyDaysAgo),
            supabaseClient.from('scripts').select('id').gte('created_at', thirtyDaysAgo)
          ])

          return new Response(JSON.stringify({
            monthlyActiveUsers: recentUsers,
            aiUsageCount: aiUsage.data?.length || 0,
            newScripts: scriptActivity.data?.length || 0
          }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          })
        } catch (error) {
          console.error('Error getting analytics:', error)
          return new Response(JSON.stringify({ error: 'Failed to get analytics' }), {
            status: 500,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          })
        }

      case 'create_user':
        try {
          const { data: adminCheck, error: adminCheckError } = await supabaseClient
            .from('admin_users')
            .select('*')
            .eq('user_id', user.id)
            .eq('is_active', true)
            .maybeSingle()

          if (adminCheckError || !adminCheck) {
            return new Response(JSON.stringify({ error: 'Admin access required' }), {
              status: 403,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            })
          }

          const { email, password, full_name, username } = data
          const { data: newUser, error: createError } = await supabaseClient.auth.admin.createUser({
            email,
            password,
            user_metadata: {
              full_name,
              username
            },
            email_confirm: true
          })

          if (createError) throw createError

          return new Response(JSON.stringify({ success: true, user: newUser }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          })
        } catch (error) {
          console.error('Error creating user:', error)
          return new Response(JSON.stringify({ error: 'Failed to create user' }), {
            status: 500,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          })
        }

      case 'delete_user':
        try {
          const { data: adminCheck, error: adminCheckError } = await supabaseClient
            .from('admin_users')
            .select('*')
            .eq('user_id', user.id)
            .eq('is_active', true)
            .maybeSingle()

          if (adminCheckError || !adminCheck) {
            return new Response(JSON.stringify({ error: 'Admin access required' }), {
              status: 403,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            })
          }

          const { userId } = data
          const { error: deleteError } = await supabaseClient.auth.admin.deleteUser(userId)

          if (deleteError) throw deleteError

          return new Response(JSON.stringify({ success: true }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          })
        } catch (error) {
          console.error('Error deleting user:', error)
          return new Response(JSON.stringify({ error: 'Failed to delete user' }), {
            status: 500,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          })
        }

      case 'toggle_user_status':
        try {
          const { data: adminCheck, error: adminCheckError } = await supabaseClient
            .from('admin_users')
            .select('*')
            .eq('user_id', user.id)
            .eq('is_active', true)
            .maybeSingle()

          if (adminCheckError || !adminCheck) {
            return new Response(JSON.stringify({ error: 'Admin access required' }), {
              status: 403,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            })
          }

          const { userId, banned } = data
          const { error: updateError } = await supabaseClient.auth.admin.updateUserById(userId, {
            ban_duration: banned ? '876000h' : 'none' // 100 years or none
          })

          if (updateError) throw updateError

          return new Response(JSON.stringify({ success: true }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          })
        } catch (error) {
          console.error('Error toggling user status:', error)
          return new Response(JSON.stringify({ error: 'Failed to toggle user status' }), {
            status: 500,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          })
        }

      case 'reset_user_password':
        try {
          const { data: adminCheck, error: adminCheckError } = await supabaseClient
            .from('admin_users')
            .select('*')
            .eq('user_id', user.id)
            .eq('is_active', true)
            .maybeSingle()

          if (adminCheckError || !adminCheck) {
            return new Response(JSON.stringify({ error: 'Admin access required' }), {
              status: 403,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            })
          }

          const { userId, newPassword, sendEmail } = data
          if (!userId) {
            return new Response(JSON.stringify({ error: 'User ID is required' }), {
              status: 400,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            })
          }

          // Fetch the user to get their email
          const { data: userData, error: getUserError } = await supabaseClient.auth.admin.getUserById(userId)
          if (getUserError || !userData?.user) {
            return new Response(JSON.stringify({ error: 'Target user not found' }), {
              status: 404,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            })
          }

          const targetEmail = userData.user.email

          // If newPassword is provided, use it; otherwise generate a temporary password
          let passwordToSet = newPassword
          if (!passwordToSet || typeof passwordToSet !== 'string' || passwordToSet.trim().length === 0) {
            const randomSuffix = Math.random().toString(36).slice(-6)
            passwordToSet = `Temp#${randomSuffix}!`
          }

          const { error: updateError } = await supabaseClient.auth.admin.updateUserById(userId, {
            password: passwordToSet
          })

          if (updateError) {
            console.error('Error updating password via admin:', updateError)
            throw updateError
          }

          let recoveryLink = null
          if (sendEmail && targetEmail) {
            try {
              const { data: linkData, error: linkError } = await supabaseClient.auth.admin.generateLink({
                type: 'recovery',
                email: targetEmail
              })
              if (!linkError && linkData?.properties?.action_link) {
                recoveryLink = linkData.properties.action_link
              }
            } catch (err) {
              console.warn('Could not generate recovery link:', err)
            }
          }

          console.log(`[reset_user_password] Password successfully reset for user ${userId} (${targetEmail}) by admin ${user.email}`)

          return new Response(JSON.stringify({
            success: true,
            temporaryPassword: passwordToSet,
            userEmail: targetEmail,
            recoveryLink
          }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          })
        } catch (error: any) {
          console.error('Error resetting user password:', error)
          return new Response(JSON.stringify({ error: error?.message || 'Failed to reset user password' }), {
            status: 500,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          })
        }

      case 'send_notification':
        try {
          const { data: adminCheck, error: adminCheckError } = await supabaseClient
            .from('admin_users')
            .select('*')
            .eq('user_id', user.id)
            .eq('is_active', true)
            .maybeSingle()

          if (adminCheckError || !adminCheck) {
            return new Response(JSON.stringify({ error: 'Admin access required' }), {
              status: 403,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            })
          }

          const { type, recipients = [], recipientDetails = [], subject, message, notificationType, actionUrl } = data
          console.log(`[send_notification] Type: ${type}, Recipients: ${recipients.length}, Subject: "${subject}", Type: ${notificationType}`)

          // 1. In-App Notifications
          if (notificationType === 'in-app' || notificationType === 'both') {
            const notificationEntries = recipients.map((recipientId: string) => ({
              user_id: recipientId,
              title: subject,
              message: message,
              type: 'system',
              action_url: actionUrl || null,
              read: false
            }))

            if (notificationEntries.length > 0) {
              console.log(`[send_notification] Inserting ${notificationEntries.length} entries into notifications table...`)
              const { data: insertData, error: insertError, count } = await supabaseClient
                .from('notifications')
                .insert(notificationEntries)
                .select()

              if (insertError) {
                console.error('[send_notification] Insert Error:', JSON.stringify(insertError))
              } else {
                console.log(`[send_notification] Successfully inserted ${count || notificationEntries.length} notifications.`)
              }
            }
          }

          // 2. Email Notifications (Integrated with Resend API)
          const emailResults = {
            sent: [] as Array<{ email: string; id: string }>,
            errors: [] as Array<{ email: string; error: string }>
          };

          if (notificationType === 'email' || notificationType === 'both') {
            const targets: Array<{ email: string; name?: string }> = [];
            const seenEmails = new Set<string>();

            // 1) From recipientDetails
            if (Array.isArray(recipientDetails)) {
              for (const rd of recipientDetails) {
                if (rd?.email && typeof rd.email === 'string') {
                  const cleaned = rd.email.trim();
                  if (cleaned && !seenEmails.has(cleaned.toLowerCase())) {
                    seenEmails.add(cleaned.toLowerCase());
                    targets.push({ email: cleaned, name: rd.full_name || rd.name });
                  }
                }
              }
            }

            // 2) From recipients list (fallback)
            for (const r of recipients) {
              if (typeof r === 'string') {
                if (r.includes('@')) {
                  const cleaned = r.trim();
                  if (!seenEmails.has(cleaned.toLowerCase())) {
                    seenEmails.add(cleaned.toLowerCase());
                    targets.push({ email: cleaned });
                  }
                } else if (r.length > 10) {
                  try {
                    const { data: userRec } = await supabaseClient.auth.admin.getUserById(r);
                    if (userRec?.user?.email) {
                      const cleaned = userRec.user.email.trim();
                      if (!seenEmails.has(cleaned.toLowerCase())) {
                        seenEmails.add(cleaned.toLowerCase());
                        targets.push({
                          email: cleaned,
                          name: userRec.user.user_metadata?.full_name || userRec.user.user_metadata?.name
                        });
                      }
                    }
                  } catch (lookupErr) {
                    console.warn(`[send_notification] User ID lookup error for ${r}:`, lookupErr);
                  }
                }
              }
            }

            console.log(`[send_notification] Delivering emails to ${targets.length} recipient(s):`, targets.map(t => t.email));

            if (targets.length === 0) {
              return new Response(JSON.stringify({ 
                error: 'No valid recipient emails found for selected users' 
              }), {
                status: 400,
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
              });
            }

            // Resolve Resend API key
            let resendApiKey = Deno.env.get('RESEND_API_KEY');
            if (!resendApiKey) {
              try {
                const { data: resendSetting } = await supabaseClient
                  .from('system_settings')
                  .select('value')
                  .eq('key', 'resend_api_key')
                  .maybeSingle();
                if (resendSetting?.value) {
                  resendApiKey = typeof resendSetting.value === 'string' ? resendSetting.value : resendSetting.value?.key;
                }
              } catch (e) {
                console.warn('[send_notification] Could not read resend_api_key from settings:', e);
              }
            }
            if (!resendApiKey) {
              return new Response(JSON.stringify({
                error: 'Email service is not configured. Please set RESEND_API_KEY in Supabase secrets or Admin System Settings.'
              }), {
                status: 500,
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
              });
            }

            // Sender configuration using verified domain notify.scriptlap.net
            let fromAddress = 'Scriptyn <notifications@notify.scriptlap.net>';
            try {
              const { data: fromSetting } = await supabaseClient
                .from('system_settings')
                .select('value')
                .eq('key', 'resend_from_email')
                .maybeSingle();
              if (fromSetting?.value && typeof fromSetting.value === 'string' && fromSetting.value.trim()) {
                fromAddress = fromSetting.value.trim();
              }
            } catch (e) {
              // Ignore
            }

            const formattedMessage = (message || '').replace(/\n/g, '<br/>');
            const safeSubject = subject || 'Notification from Scriptyn';

            // Resolve target URL - defaults to user's dashboard on www.scriptyn.com
            let targetUrl = 'https://www.scriptyn.com/dashboard';
            if (actionUrl && typeof actionUrl === 'string' && actionUrl.trim()) {
              const trimmedUrl = actionUrl.trim();
              if (trimmedUrl.startsWith('http://') || trimmedUrl.startsWith('https://')) {
                targetUrl = trimmedUrl;
              } else if (trimmedUrl.startsWith('www.')) {
                targetUrl = `https://${trimmedUrl}`;
              } else if (trimmedUrl.startsWith('/')) {
                targetUrl = `https://www.scriptyn.com${trimmedUrl}`;
              } else {
                targetUrl = `https://www.scriptyn.com/${trimmedUrl}`;
              }
            }

            const actionButtonHtml = `
              <div style="margin-top: 28px; text-align: center;">
                <a href="${targetUrl}" 
                   style="display: inline-block; background-color: #10b981; color: #ffffff !important; text-decoration: none; padding: 13px 32px; border-radius: 8px; font-weight: 600; font-size: 15px; box-shadow: 0 4px 14px rgba(16, 185, 129, 0.35);">
                  Open in Scriptyn
                </a>
              </div>
            `;

            for (const target of targets) {
              const greeting = target.name ? `Hello ${target.name},` : 'Hello,';
              const emailHtml = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${safeSubject}</title>
</head>
<body style="margin: 0; padding: 24px 12px; background-color: #0b1120; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #e2e8f0;">
  <table width="100%" border="0" cellspacing="0" cellpadding="0" style="max-width: 600px; margin: 0 auto; background-color: #1e293b; border-radius: 12px; overflow: hidden; border: 1px solid #334155;">
    <tr>
      <td style="background: linear-gradient(135deg, #059669 0%, #10b981 100%); padding: 24px 32px; text-align: center;">
        <table border="0" cellspacing="0" cellpadding="0" style="margin: 0 auto;">
          <tr>
            <td style="vertical-align: middle; padding-right: 12px;">
              <img src="https://www.scriptyn.com/brand/logo.png" alt="Scriptyn Logo" width="38" height="38" style="display: block; width: 38px; height: 38px; border-radius: 8px; border: 0;" />
            </td>
            <td style="vertical-align: middle;">
              <span style="color: #ffffff; font-size: 24px; font-weight: 700; letter-spacing: -0.5px; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">Scriptyn</span>
            </td>
          </tr>
        </table>
      </td>
    </tr>
    <tr>
      <td style="padding: 32px 32px 24px 32px;">
        <p style="margin: 0 0 16px 0; font-size: 15px; color: #94a3b8;">${greeting}</p>
        <h2 style="margin: 0 0 20px 0; font-size: 19px; color: #ffffff; font-weight: 600;">${safeSubject}</h2>
        <div style="background-color: #0f172a; border-left: 4px solid #10b981; border-radius: 6px; padding: 18px 20px; font-size: 15px; line-height: 1.6; color: #cbd5e1;">
          ${formattedMessage}
        </div>
        ${actionButtonHtml}
      </td>
    </tr>
    <tr>
      <td style="padding: 20px 32px; background-color: #0f172a; border-top: 1px solid #334155; text-align: center; font-size: 12px; color: #64748b;">
        <p style="margin: 0 0 6px 0;">This is an official administrative notification from <a href="https://www.scriptyn.com" style="color: #10b981; text-decoration: none;">Scriptyn</a>.</p>
        <p style="margin: 0;">Please do not reply directly to this automated email.</p>
      </td>
    </tr>
  </table>
</body>
</html>
              `;

              try {
                console.log(`[send_notification] Sending email to ${target.email} from ${fromAddress}`);
                const resendResponse = await fetch('https://api.resend.com/emails', {
                  method: 'POST',
                  headers: {
                    'Authorization': `Bearer ${resendApiKey}`,
                    'Content-Type': 'application/json',
                  },
                  body: JSON.stringify({
                    from: fromAddress,
                    to: [target.email],
                    subject: safeSubject,
                    html: emailHtml,
                  }),
                });

                const resendData = await resendResponse.json();
                if (!resendResponse.ok) {
                  console.error(`[send_notification] Resend API error for ${target.email}:`, resendData);
                  emailResults.errors.push({ email: target.email, error: resendData.message || 'Resend delivery failed' });
                } else {
                  console.log(`[send_notification] Resend success for ${target.email}:`, resendData.id);
                  emailResults.sent.push({ email: target.email, id: resendData.id });
                }
              } catch (sendErr: any) {
                console.error(`[send_notification] Network error for ${target.email}:`, sendErr);
                emailResults.errors.push({ email: target.email, error: sendErr.message || 'Network error' });
              }
            }

            if (emailResults.sent.length === 0 && emailResults.errors.length > 0) {
              const firstErr = emailResults.errors[0]?.error || 'Failed to deliver email';
              return new Response(JSON.stringify({ 
                error: `Email delivery failed: ${firstErr}`,
                details: emailResults 
              }), {
                status: 500,
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
              });
            }
          }

          return new Response(JSON.stringify({ 
            success: true, 
            sentCount: emailResults.sent.length,
            failedCount: emailResults.errors.length,
            totalRecipients: recipients.length,
            details: emailResults
          }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        } catch (error: any) {
          console.error('Error sending notification:', error)
          return new Response(JSON.stringify({ error: 'Failed to send notification', message: error.message }), {
            status: 500,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          })
        }

      case 'create_subscription_plan':
        try {
          const { data: adminCheck, error: adminCheckError } = await supabaseClient
            .from('admin_users')
            .select('*')
            .eq('user_id', user.id)
            .eq('is_active', true)
            .maybeSingle()

          if (adminCheckError || !adminCheck) {
            return new Response(JSON.stringify({ error: 'Admin access required' }), {
              status: 403,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            })
          }

          const { name, description, price, interval, features, limits, isActive } = data

          // Here you would create the plan in your subscription system (Stripe, etc.)
          console.log('Creating subscription plan:', name, price, interval)

          return new Response(JSON.stringify({ success: true, planId: 'new-plan-id' }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          })
        } catch (error) {
          console.error('Error creating subscription plan:', error)
          return new Response(JSON.stringify({ error: 'Failed to create subscription plan' }), {
            status: 500,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          })
        }

      case 'update_admin_status':
        try {
          // Check if sender is super admin
          const { data: isSuper, error: superCheckError } = await (supabaseClient.rpc as any)('is_super_admin', {
            user_id: user.id
          });

          if (superCheckError || !isSuper) {
            return new Response(JSON.stringify({ error: 'Super Admin access required for this operation' }), {
              status: 403,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            })
          }

          const { adminId, isActive } = data;
          const { error: updateError } = await supabaseClient
            .from('admin_users')
            .update({ is_active: isActive })
            .eq('id', adminId);

          if (updateError) throw updateError;

          return new Response(JSON.stringify({ success: true }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          })
        } catch (error: any) {
          console.error('Error updating admin status:', error)
          return new Response(JSON.stringify({ error: 'Failed to update admin status', message: error.message }), {
            status: 500,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          })
        }

      case 'list_notifications':
        try {
          const { data: adminCheck, error: adminCheckError } = await supabaseClient
            .from('admin_users')
            .select('*')
            .eq('user_id', user.id)
            .eq('is_active', true)
            .maybeSingle()

          if (adminCheckError || !adminCheck) {
            return new Response(JSON.stringify({ error: 'Admin access required' }), {
              status: 403,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            })
          }

          const { data: notifications, error: fetchError } = await supabaseClient
            .from('notifications')
            .select('*')
            .eq('type', 'system')
            .order('created_at', { ascending: false })
            .limit(100)

          if (fetchError) throw fetchError

          return new Response(JSON.stringify({ notifications }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          })
        } catch (error: any) {
          console.error('Error listing notifications:', error)
          return new Response(JSON.stringify({ error: 'Failed to list notifications', message: error.message }), {
            status: 500,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          })
        }

      case 'create_admin_role':
        try {
          const { data: adminCheck, error: adminCheckError } = await supabaseClient
            .from('admin_users')
            .select('*')
            .eq('user_id', user.id)
            .eq('is_active', true)
            .maybeSingle()

          if (adminCheckError || !adminCheck) {
            return new Response(JSON.stringify({ error: 'Admin access required' }), {
              status: 403,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            })
          }

          const roleData = data

          // Store admin role in database
          const { error: roleError } = await supabaseClient
            .from('admin_roles')
            .insert({
              name: roleData.name,
              level: roleData.level,
              permissions: roleData.permissions,
              color: roleData.color,
              can_manage_users: roleData.canManageUsers,
              can_manage_subscriptions: roleData.canManageSubscriptions,
              can_manage_system: roleData.canManageSystem,
              can_view_analytics: roleData.canViewAnalytics,
              can_send_notifications: roleData.canSendNotifications,
              can_manage_admins: roleData.canManageAdmins,
              created_by: user.id
            })

          if (roleError) throw roleError

          return new Response(JSON.stringify({ success: true }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          })
        } catch (error) {
          console.error('Error creating admin role:', error)
          return new Response(JSON.stringify({ error: 'Failed to create admin role' }), {
            status: 500,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          })
        }

      case 'get_sentry_issues':
        try {
          const { data: adminCheck, error: adminCheckError } = await supabaseClient
            .from('admin_users')
            .select('*')
            .eq('user_id', user.id)
            .eq('is_active', true)
            .maybeSingle()

          if (adminCheckError || !adminCheck) {
            return new Response(JSON.stringify({ error: 'Admin access required' }), {
              status: 200,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            })
          }

          const sentryToken = Deno.env.get('SENTRY_AUTH_TOKEN');
          if (!sentryToken) {
            return new Response(JSON.stringify({ error: 'SENTRY_AUTH_TOKEN is not configured. Did you pass --env-file .env?' }), {
              status: 200,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            })
          }

          const orgSlug = data.orgSlug;
          const projectSlug = data.projectSlug;

          if (!orgSlug || !projectSlug) {
             return new Response(JSON.stringify({ error: 'Missing orgSlug or projectSlug' }), {
              status: 200,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            })
          }

          const sentryApiUrl = `https://sentry.io/api/0/projects/${orgSlug}/${projectSlug}/issues/?statsPeriod=14d&query=is:unresolved`;
          const sentryRes = await fetch(sentryApiUrl, {
            headers: {
              'Authorization': `Bearer ${sentryToken}`,
              'Content-Type': 'application/json'
            }
          });

          if (!sentryRes.ok) {
             const errorText = await sentryRes.text();
             console.error('Sentry API Error:', sentryRes.status, errorText);
             return new Response(JSON.stringify({ error: `Sentry API Error (${sentryRes.status}): ${errorText}` }), {
              status: 200,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            })
          }

          const issues = await sentryRes.json();

          return new Response(JSON.stringify({ success: true, issues }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          })
        } catch (error: any) {
          console.error('Error fetching sentry issues:', error)
          return new Response(JSON.stringify({ error: `Failed to fetch sentry issues: ${error.message}` }), {
            status: 200,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          })
        }

      default:
        return new Response(JSON.stringify({ error: 'Invalid operation' }), {
          status: 400,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        })
    }
  } catch (err: any) {
    console.error('Admin operations error:', err);
    return new Response(JSON.stringify({
      error: err.message || 'An unexpected error occurred in the Edge Function',
      details: err.stack || err
    }), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
})
